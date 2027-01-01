'use strict';
// Speed limits: they have to hold although FastTrack is on, and leave nothing behind.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path');
process.env.XPLOBOX_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'xb-queues-')); process.env.XPLOBOX_API_RATE_LIMIT = '100000'; process.env.XPLOBOX_UNDO_TEST_S = '0.4';
const { startMockRouter } = require('../mock-router.js');
const app = require('../../server-enhanced.js');
let srv, base; const routers = [];
async function open() {
  const router = await startMockRouter({ port: 0, anyUser: true }); routers.push(router);
  const go = async (method, url, body, headers = {}) => { const r = await fetch(base + url, { method, headers: { 'content-type': 'application/json', ...(go.id ? { 'x-session-id': go.id } : {}), ...headers }, body: body && JSON.stringify(body) }); return { status: r.status, headers: r.headers, body: await r.json() }; };
  const who = { host: '127.0.0.1', port: router.port, username: 'admin', password: 'test' }; let r = await go('POST', '/api/login', who);
  if (r.status === 409) r = await go('POST', '/api/login', { ...who, acceptFingerprint: r.body.hostKey.fingerprint }); assert.equal(r.status, 200, JSON.stringify(r.body)); go.id = r.body.sessionId;
  const menu = (m) => router.config[m] || [], list = () => menu('/ip firewall address-list').filter(x => x.list === 'xplobox-limited').map(x => x.address);
  const rules = () => menu('/ip firewall filter').map((x, i) => [x.comment, i]).filter(x => /^xplobox-nofast/.test(x[0])), fast = () => menu('/ip firewall filter').findIndex(x => x.action === 'fasttrack-connection');
  const ok = async (url, body) => { const x = await go('POST', url, body, { 'x-check': '1' }); assert.equal(x.status, 200, `${url} ${JSON.stringify(x.body)}`); return x; };
  const undo = async (x) => { const u = await go('POST', '/api/undo/last', { id: x.headers.get('x-undo-id') }); assert.equal(u.status, 200, JSON.stringify(u.body)); };
  return { router, go, ok, undo, menu, list, rules, fast, limits: async () => (await go('GET', '/api/bandwidth/limits')).body };
}
before(async () => { srv = await app.start(0, '127.0.0.1', { quiet: true }); base = `http://127.0.0.1:${srv.address().port}`; });
after(() => { srv.close(); srv.closeAllConnections(); for (const r of routers) r.close(); setTimeout(() => process.exit(process.exitCode || 0), 200).unref(); });

test('a limit is kept out of FastTrack, before the FastTrack rule; the last one takes the rules with it', async () => {
  const { ok, undo, menu, list, rules, fast, limits } = await open(), before = structuredClone(menu('/ip firewall filter'));
  await ok('/api/bandwidth/queue/add', { name: 'tv', target: '192.168.88.21', down: '20M', up: '5M' });
  assert.deepEqual(list(), ['192.168.88.21']); assert.deepEqual(rules().map(x => x[0]), ['xplobox-nofast:src', 'xplobox-nofast:dst']); assert.ok(rules().every(x => x[1] < fast()), 'before FastTrack');
  for (const r of menu('/ip firewall filter').filter(x => /^xplobox-nofast/.test(x.comment))) { assert.equal(r.action, 'accept'); assert.equal(r['connection-state'], 'established,related', 'nothing new is opened'); }
  await ok('/api/bandwidth/queue/add', { name: 'pc', target: '192.168.88.20', down: '10M', up: '10M' }); assert.equal(rules().length, 2); assert.equal(list().length, 2);
  // Pause, and Undo of the pause.
  let v = await limits(), tv = v.queues.find(x => x.name === 'tv'); assert.equal(v.escapes, false); assert.equal(tv.down, '20M'); assert.equal(tv.up, '5M');
  const p = await ok('/api/bandwidth/queue/toggle', { id: tv.id, name: 'tv', disabled: true }); assert.deepEqual(list(), ['192.168.88.20']); assert.equal((await limits()).queues.find(x => x.name === 'tv').disabled, true);
  await undo(p); assert.equal(list().length, 2); assert.equal((await limits()).queues.find(x => x.name === 'tv').disabled, false);
  // Another device and speed; Undo brings back both.
  const c = await ok('/api/bandwidth/queue/set', { id: tv.id, name: 'tv', target: '192.168.88.55', down: '30M', up: '6M', priority: 'high' });
  assert.deepEqual(list().sort(), ['192.168.88.20', '192.168.88.55']); assert.equal(menu('/queue simple')[0]['max-limit'], '6M/30M');
  await undo(c); assert.deepEqual(list().sort(), ['192.168.88.20', '192.168.88.21']); assert.equal(menu('/queue simple')[0]['max-limit'], '5M/20M');
  // Remove both: the firewall is as it was. Undo of the last one brings its exceptions back.
  await ok('/api/bandwidth/queue/remove', { name: 'pc' }); const last = await ok('/api/bandwidth/queue/remove', { id: tv.id, name: 'tv' });
  assert.deepEqual(menu('/ip firewall filter').map(x => x.comment), before.map(x => x.comment)); assert.deepEqual(list(), []);
  await undo(last); assert.deepEqual(list(), ['192.168.88.21']); assert.equal(rules().length, 2); assert.ok(rules().every(x => x[1] < fast()));
});

test('limits made in WinBox: the page says that they leak, and one button repairs it', async () => {
  const { router, ok, menu, list, rules, limits } = await open();
  menu('/queue simple').push({ name: 'John TV', target: '192.168.88.21/32', 'max-limit': '5M/20M', priority: '8/8' }, { name: 'port', target: 'ether5', 'max-limit': '5M/5M', priority: '8/8' });
  assert.equal((await limits()).escapes, true); await ok('/api/bandwidth/repair', {}); assert.equal((await limits()).escapes, false);
  assert.deepEqual(list(), ['192.168.88.21']); assert.deepEqual(rules().map(x => x[0]).sort(), ['xplobox-nofast:dst', 'xplobox-nofast:in:ether5', 'xplobox-nofast:out:ether5', 'xplobox-nofast:src']);
  const n = router.log.length; await ok('/api/bandwidth/repair', {}); assert.equal(router.log.slice(n).filter(c => / (add|set|remove) /.test(c)).length, 0, 'nothing to do the second time');
  const q = (await limits()).queues.find(x => x.name === 'John TV'); await ok('/api/bandwidth/queue/remove', { id: q.id, name: 'John TV' }); assert.deepEqual(menu('/queue simple').map(x => x.name), ['port']); // a name with a space
  router.config['/ip firewall filter'] = menu('/ip firewall filter').filter(x => x.action !== 'fasttrack-connection'); assert.equal((await limits()).escapes, false, 'without FastTrack every limit holds');
});

test('a limit may have any name, also the address itself', async () => {
  const { go, menu, router } = await open(), post = (url, body) => go('POST', url, body, { 'x-check': '1' });
  for (const name of ['Ali\'s "big" PC $x', '192.168.88.0/24', 'علی', 'x"; /system reboot', 'a [/system reboot] $[/system reboot]']) {
    const at = router.log.length, r = await post('/api/bandwidth/queue/add', { name: ` ${name} `, target: `192.168.88.${30 + menu('/queue simple').length}`, down: '5M', up: '1M' }); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(menu('/queue simple').at(-1).name, name);
    for (const c of router.log.slice(at)) assert.doesNotMatch(String(c).replace(/"(?:[^"\\]|\\.)*"/g, '""'), /reboot/, 'only inside quotes'); assert.doesNotMatch(router.log.slice(at).join('\n'), /(^|[^\\])\$[x[]/, 'no variable and no command in the text');
  }
  assert.equal((await post('/api/bandwidth/queue/add', { name: ' ', target: '192.168.88.20', down: '5M', up: '1M' })).status, 400); assert.equal((await post('/api/bandwidth/queue/add', { name: 'a\nb', target: '192.168.88.20', down: '5M', up: '1M' })).status, 400);
});

test('the router uses the first limit that fits: a new one is put in front of a wider one, a second one for the same device is refused', async () => {
  const { go, ok, undo, menu, limits } = await open(), names = () => menu('/queue simple').map(x => x.name), net = '192.168.88.0/24', set = async (name, target, down = '1M') => ({ id: (await limits()).queues.find(x => x.name === name).id, name, target, down, up: '1M' });
  await ok('/api/bandwidth/queue/add', { name: 'house', target: net, down: '50M', up: '50M' }); await ok('/api/bandwidth/queue/add', { name: 'tv', target: '192.168.88.21', down: '20M', up: '5M' }); assert.deepEqual(names(), ['tv', 'house']);
  for (const target of ['192.168.88.21', '192.168.88.21/32']) { const r = await go('POST', '/api/bandwidth/queue/add', { name: 'tv2', target, down: '1M', up: '1M' }); assert.equal(r.status, 409); assert.match(r.body.error, /"tv"/); }
  // Another device: in front of the wider one, and Undo puts it back where it was (at the end, and in the middle).
  await ok('/api/bandwidth/queue/add', { name: 'far', target: '10.9.0.5', down: '1M', up: '1M' }); assert.deepEqual(names(), ['tv', 'house', 'far']);
  let c = await ok('/api/bandwidth/queue/set', await set('far', '192.168.88.30')); assert.deepEqual(names(), ['tv', 'far', 'house']); await undo(c); assert.deepEqual(names(), ['tv', 'house', 'far']); assert.equal(menu('/queue simple')[2].target.replace('/32', ''), '10.9.0.5');
  await ok('/api/bandwidth/queue/add', { name: 'end', target: '10.9.0.6', down: '1M', up: '1M' }); c = await ok('/api/bandwidth/queue/set', await set('far', '192.168.88.30')); await undo(c); assert.deepEqual(names(), ['tv', 'house', 'far', 'end']);
  assert.equal((await go('POST', '/api/bandwidth/queue/set', await set('far', '192.168.88.21'))).status, 409); await ok('/api/bandwidth/queue/set', await set('tv', '192.168.88.21', '2M'));
  assert.ok((await limits()).queues.every(x => !x.behind));
  // Made in WinBox in the wrong order: shown, and one button repairs what can be repaired.
  menu('/queue simple').push({ name: 'late', target: '192.168.88.40/32', 'max-limit': '1M/1M' }, { name: 'twin', target: '192.168.88.21/32', 'max-limit': '1M/1M' }, { name: 'night', target: '192.168.88.21/32', 'max-limit': '1M/1M', _flags: 'X' });
  const behind = async () => (await limits()).queues.filter(x => x.behind).map(x => [x.name, x.behind, x.twin]); assert.deepEqual(await behind(), [['late', 'house', false], ['twin', 'tv', true]]);
  await ok('/api/bandwidth/repair', {}); assert.deepEqual(await behind(), [['twin', 'tv', true]]); assert.ok(names().indexOf('late') < names().indexOf('house'));
});

test('what passed is read although RouterOS writes it on several lines', async () => {
  const { go, menu, limits } = await open(); menu('/queue simple').push({ name: 'a b', target: '192.168.88.21/32', 'max-limit': '5M/20M', bytes: '447968/1304804', packets: '5162/7091' });
  const q = (await limits()).queues[0]; assert.deepEqual([q.upBytes, q.downBytes], [447968, 1304804]); const old = (await go('GET', '/api/bandwidth')).body[0]; assert.deepEqual([old.rxBytes, old.txBytes, old.packets], [447968, 1304804, '5162/7091']);
  menu('/ip firewall filter').push({ chain: 'forward', action: 'drop', comment: 'x', packets: '1234' }, { chain: 'forward', action: 'accept', comment: 'y', packets: '99' }); const f = (await go('GET', '/api/firewall')).body; assert.ok(f.droppedPackets >= 1234 && !String(f.droppedPackets).endsWith('1333'), JSON.stringify(f));
});

test('a refused exception takes the limit back instead of saying "created"', async () => {
  const { router, go, menu } = await open(); router.failOn.push(/^\/ip firewall filter add .*xplobox-nofast/);
  const r = await go('POST', '/api/bandwidth/queue/add', { name: 'tv', target: '192.168.88.21', down: '20M', up: '5M' }); assert.equal(r.status, 500); assert.match(r.body.error, /FastTrack/); assert.deepEqual(menu('/queue simple'), []);
});

test('equal sharing for the whole network, and a single device stands before it', async () => {
  const { go, ok, undo, menu, limits } = await open();
  for (const b of [{ down: 0.5, up: 5 }, { down: 'fast', up: 5 }, { down: 100 }]) assert.equal((await go('POST', '/api/bandwidth/fair', b)).status, 400, JSON.stringify(b));
  await ok('/api/bandwidth/fair', { down: 100, up: 20 }); const f = menu('/queue simple')[0]; assert.equal(f['max-limit'], '19000k/95000k'); assert.match(f.queue, /^pcq-upload-default\/pcq-download-default$/); assert.equal(f.target, '192.168.88.0/24');
  await ok('/api/bandwidth/queue/add', { name: 'tv', target: '192.168.88.21', down: '20M', up: '5M' }); assert.deepEqual(menu('/queue simple').map(x => x.name), ['tv', 'xplobox-fair-share']);
  assert.equal((await limits()).queues[1].fair, true); const off = await ok('/api/bandwidth/fair', {}); assert.deepEqual(menu('/queue simple').map(x => x.name), ['tv']);
  await undo(off); assert.deepEqual(menu('/queue simple').map(x => x.name), ['tv', 'xplobox-fair-share']);
});

test('wrong input, and limits the router made itself', async () => {
  const { go, menu, limits } = await open(); menu('/queue simple').push({ _flags: 'D', name: '<pppoe-x>', target: '<pppoe-x>', 'max-limit': '1M/1M' });
  const q = (await limits()).queues[0]; assert.equal(q.dynamic, true);
  for (const u of ['toggle', 'remove']) { const r = await go('POST', `/api/bandwidth/queue/${u}`, { id: q.id, name: q.name, disabled: true }); assert.equal(r.status, 400, u); assert.match(r.body.error, /package/); }
  assert.equal((await go('POST', '/api/bandwidth/queue/set', { id: '*FFF', name: 'x', target: '1.1.1.1', down: '1M', up: '1M' })).status, 409);
  for (const b of [{ name: 'x', target: '', down: '1M', up: '1M' }, { name: 'x', target: '192.168.88.9', down: '0', up: '1M' }, { name: 'x', target: 'ether1"; /system reboot', down: '1M', up: '1M' }]) assert.equal((await go('POST', '/api/bandwidth/queue/add', b)).status, 400);
});
