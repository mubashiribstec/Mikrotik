'use strict';
// What a program that runs for months needs: settings history, load and restart alerts, live
// updates that don't disturb the router, an orderly stop, an error log, files that survive a crash.
const os = require('os'), fs = require('fs'), path = require('path');
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'xb-prod-'));
process.env.XPLOBOX_DATA_DIR = DATA; process.env.XPLOBOX_API_RATE_LIMIT = '1000000'; process.env.XPLOBOX_MONITOR_MS = '60';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('child_process');
const WebSocket = require('ws');
const { startMockRouter } = require('../mock-router.js');
const { compare, createSettingsHistory, KEEP } = require('../../lib/settings-history.js');
const { writePrivate, readJson } = require('../../lib/safe-file.js');
const { anonymous, menuOf } = require('../../lib/problem-report.js');

let I, router, srv, base, sid;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const until = async (what, fn, ms = 8000) => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; assert.ok(Date.now() < end, `waited for: ${what}`); await sleep(30); } };
const request = (b) => async (p, body, id) => {
  const r = await fetch(b + p, { method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', 'x-session-id': id || sid }, body: body && JSON.stringify(body) });
  return { status: r.status, body: await r.json(), headers: r.headers };
};
const loginAt = async (b) => {
  const go = (x) => fetch(`${b}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ host: '127.0.0.1', port: router.port, username: 'admin', password: 'test', ...x }) }).then(r => r.json());
  const a = await go(); return a.sessionId || (await go({ acceptFingerprint: a.hostKey.fingerprint })).sessionId;
};
let call;
const EXPORT = '# 2026-12-23 by RouterOS 7.16.1\n/interface bridge\nadd name=bridge\n/ip firewall filter\nadd action=accept chain=input comment="a b" \\\n    protocol=icmp\nadd action=drop chain=input\n';
const RESOURCE = (cpu, free, uptime) => `                   uptime: ${uptime}\n                  version: 7.16.1 (stable)\n              free-memory: ${free}MiB\n             total-memory: 1000.0MiB\n                 cpu-load: ${cpu}%\n               board-name: RB5009\n`;

before(async () => {
  const mod = require('../../server-enhanced.js'); I = mod._internals;
  router = await startMockRouter({ port: 0 }); router.config._answers = { '/export': EXPORT };
  srv = await mod.start(0, '127.0.0.1', { quiet: true }); base = `http://127.0.0.1:${srv.address().port}`; call = request(base);
  sid = await loginAt(base); assert.ok(sid);
});
after(() => { for (const id of [...I.sessions.keys()]) I.endSession(id); srv.closeAllConnections(); srv.close(); router.close(); fs.rmSync(DATA, { recursive: true, force: true }); });

test('settings history: the daily copy, a change by somebody else, compare, delete', async () => {
  const first = await until('daily copy', async () => { const l = (await call('/api/config/snapshots')).body; return l.length && l; });
  assert.equal(first[0].label, 'Daily copy'); assert.ok(Math.abs(new Date(first[0].ts) - Date.now()) < 10000);
  let r = await call('/api/config/snapshot', {}); assert.equal(r.body.same, true); assert.match(r.body.message, /Nothing changed/);
  assert.equal((await call('/api/config/snapshots')).body.length, 1, 'no second copy of the same settings');

  router.config._answers['/export'] = EXPORT.replace('# 2026-12-23', '# 2026-12-24').replace('add action=drop chain=input\n', 'add action=drop chain=input disabled=yes\n/ip dns\nset servers=9.9.9.9\n');
  r = await call(`/api/config/compare?from=${first[0].id}`); assert.equal(r.status, 200);
  assert.deepEqual(r.body.added, [{ section: '/ip firewall filter', line: 'add action=drop chain=input disabled=yes' }, { section: '/ip dns', line: 'set servers=9.9.9.9' }]);
  assert.deepEqual(r.body.removed, [{ section: '/ip firewall filter', line: 'add action=drop chain=input' }]);
  r = await call('/api/config/snapshot', { label: 'before the\nholiday' }); assert.equal(r.body.same, false); assert.deepEqual([r.body.added, r.body.removed], [2, 1]);
  const list = (await call('/api/config/snapshots')).body; assert.deepEqual(list.map(x => x.label), ['before the holiday', 'Daily copy']);
  r = await call(`/api/config/compare?from=${list[1].id}&to=${list[0].id}`); assert.equal(r.body.added.length, 2);

  // the next day the monitor notices the change and tells it once, in the list only
  const w = [...I.monitor.watchers.values()][0], d = I.monitor.data(w);
  router.config._answers['/export'] = EXPORT; d.copyDay = '2026-01-01';
  const e = await until('told', async () => (await call('/api/monitor')).body.events.find(x => x.kind === 'settings')); assert.match(e.text, /changed since the last copy: 1 added, 2 removed/);

  // only this router's copies, and no way out of the folder
  for (const id of ['../../known-routers', '..%2F..%2Fknown-routers', 'x', `${list[0].id}x`]) assert.equal((await call(`/api/config/snapshot/${encodeURIComponent(id)}`)).status, 404, id);
  assert.equal((await call('/api/config/compare?from=x')).status, 404); assert.equal((await call('/api/config/snapshot/delete', { id: '../x' })).status, 404);
  assert.equal((await call('/api/config/snapshots', null, 'nobody')).status, 401);
  const n = (await call('/api/config/snapshots')).body.length;
  assert.equal((await call('/api/config/snapshot/delete', { id: list[0].id })).status, 200); assert.equal((await call('/api/config/snapshots')).body.length, n - 1);
  const dir = path.join(DATA, 'history'), sub = path.join(dir, fs.readdirSync(dir)[0]);
  if (process.platform !== 'win32') for (const f of fs.readdirSync(sub)) assert.equal(fs.statSync(path.join(sub, f)).mode & 0o777, 0o600);
  // switched off: no copy any more
  assert.equal((await call('/api/monitor/settings', { history: false })).status, 200); d.copyDay = '2026-01-01'; await sleep(400); assert.equal(d.copyDay, '2026-01-01');
});

test('settings history: order, limit, equal lines, a folder that can\'t be written', () => {
  const twice = compare('/a\nadd x=1\nadd x=1\n', '/a\nadd x=1\n/b\nadd x=1\n'); assert.deepEqual([twice.added, twice.removed], [[{ section: '/b', line: 'add x=1' }], [{ section: '/a', line: 'add x=1' }]]);
  const h = createSettingsHistory(path.join(DATA, 'h1')); for (let i = 0; i < KEEP + 5; i++) h.save('r1', `/a\nadd n=${i}\n`, `n${i}`);
  const l = h.list('r1'); assert.equal(l.length, KEEP); assert.equal(new Set(l.map(x => x.id)).size, KEEP); assert.deepEqual(h.list('r2'), []);
  fs.writeFileSync(path.join(DATA, 'h2'), 'a file where the folder should be');
  const m = createSettingsHistory(path.join(DATA, 'h2')); const r = m.save('r1', '/a\nadd\n', 'x'); assert.ok(r.problem); assert.equal(m.list('r1')[0].notSaved, true); assert.match(m.read('r1', r.id), /add/);
});

test('the router restarted, its processor is busy, its memory is full: told once, and when it is over', async () => {
  const events = async (k) => (await call('/api/monitor')).body.events.filter(e => e.kind === k);
  assert.equal((await events('restart')).length, 0);
  router.config._answers['/system resource print'] = RESOURCE(97, '20.0', '0s');
  const cpu = await until('busy', async () => (await events('cpuHigh'))[0]); assert.match(cpu.text, /very busy \(97%\)/); assert.match((await until('full', async () => (await events('memHigh'))[0])).text, /almost full \(98%\)/);
  const w = [...I.monitor.watchers.values()][0], d = I.monitor.data(w);
  router.config._answers['/system resource print'] = RESOURCE(85, '100.0', '30s'); d.seenAt = Date.now() - 3600000; // XploBox was closed for an hour
  assert.match((await until('restart', async () => (await events('restart'))[0])).text, /The router restarted at/);
  await sleep(500); assert.equal((await events('restart')).length, 1); assert.equal((await events('cpuHigh')).length, 1, '85% is not yet normal');
  router.config._answers['/system resource print'] = RESOURCE(5, '900.0', '1d'); await until('calm', async () => (await events('cpuHigh')).length === 2); await until('free', async () => (await events('memHigh')).length === 2);
  assert.match((await events('cpuHigh'))[0].text, /calm again \(5%\)/); delete router.config._answers['/system resource print'];
  assert.deepEqual(['1w2d03:04:05', '1d2h3m4s', '00:00:07', '45s', '', 'unknown'].map(I.uptimeSeconds), [788645, 93784, 7, 45, 0, 0]);
});

test('live updates: only what a page asked for, only when it changed', async () => {
  const { createLive } = require('../../lib/live.js'), http = require('http');
  const server = http.createServer(); await new Promise(r => server.listen(0, '127.0.0.1', r));
  let value = 1, asked = { a: 0, b: 0 }, connected = true;
  const live = createLive({ everyMs: 30, topics: { a: async () => { asked.a++; await sleep(5); return { value }; }, b: async () => { asked.b++; return 1; } }, getConnection: (id) => { if (id !== 's') throw new Error('no'); return { isConnected: connected }; }, isAllowedHostHeader: () => true, isSameOrigin: () => true, onTerminal() {} });
  live.attach(server); const got = [], ws = new WebSocket(`ws://127.0.0.1:${server.address().port}/ws`); ws.on('message', m => got.push(JSON.parse(m)));
  await new Promise(r => ws.on('open', r)); ws.send('{"action":"auth","sessionId":"s"}'); await until('in', () => got.some(m => m.type === 'auth-ok'));
  await sleep(150); assert.deepEqual(asked, { a: 0, b: 0 }, 'nobody looks: the router is left alone');
  ws.send('{"action":"subscribe","endpoint":"a"}'); ws.send('{"action":"subscribe","endpoint":"constructor"}'); ws.send('null'); ws.send('not json');
  const data = () => got.filter(m => m.type === 'a').map(m => m.data.value);
  await until('first', () => data().length === 1); await sleep(150); assert.deepEqual(data(), [1]); value = 2; await until('second', () => data().length === 2); assert.equal(asked.b, 0); assert.ok(asked.a > 3);
  ws.send('{"action":"unsubscribe","endpoint":"a"}'); await sleep(60); const n = asked.a; await sleep(120); assert.equal(asked.a, n); connected = false;
  const closed = new Promise(r => ws.on('close', (c, why) => r([c, String(why)]))); live.end('s', 'Logged out'); assert.deepEqual(await closed, [4001, 'Logged out']); live.wss.close(); server.close();
});

test('stop: a change that is being made is finished, new ones are refused, files are saved', { skip: process.platform === 'win32' }, async () => {
  const dir = path.join(DATA, 'stop'), child = spawn(process.execPath, [path.join(__dirname, '../../server-enhanced.js')], { env: { ...process.env, XPLOBOX_DATA_DIR: dir, PORT: '0', HOST: '127.0.0.1', XPLOBOX_INSTANCE: 'k'.repeat(32) } });
  let log = ''; child.stdout.on('data', d => { log += d; }); child.stderr.on('data', d => { log += d; }); const done = new Promise(r => child.on('close', r));
  try {
    const port = (await until('running', () => /localhost:(\d+)/.exec(log)))[1], there = `http://127.0.0.1:${port}`, ask = request(there), id = await loginAt(there);
    await until('watching', async () => (await ask('/api/monitor', null, id)).status === 200);
    assert.equal((await ask('/api/stop', {}, id)).status, 404, 'only with the key of this copy');
    router.config._slow = { match: /dns static add/, ms: 900 };
    const change = ask('/api/dns/static/add', { name: 'slow.lan', address: '192.168.88.5' }, id); await sleep(300);
    child.kill('SIGTERM'); await sleep(100);
    const late = await ask('/api/dns/static/add', { name: 'late.lan', address: '192.168.88.6' }, id); assert.equal(late.status, 503); assert.match(late.body.error, /stopping/);
    assert.equal((await change).status, 200); assert.equal(await done, 0, log);
    const names = router.config['/ip dns static'].map(x => x.name); assert.ok(names.includes('slow.lan') && !names.includes('late.lan'));
    assert.equal(fs.readdirSync(path.join(dir, 'routers')).filter(f => /\.json$/.test(f)).length, 1);
  } finally { delete router.config._slow; child.kill('SIGKILL'); }
});

test('a fault in XploBox is written down without secrets and does not look like an answer of the router', async () => {
  const conn = I.connections.get(sid), real = conn.execute; conn.execute = async () => undefined.length; // a programming error
  let r; try { r = await call('/api/dns/static/add', { name: 'x.lan', address: '192.168.88.7' }); } finally { conn.execute = real; }
  assert.equal(r.status, 500); assert.match(r.body.error, /went wrong inside XploBox/);
  const text = fs.readFileSync(path.join(DATA, 'errors.log'), 'utf8'), e = JSON.parse(text.trim().split('\n').at(-1)); assert.equal(e.kind, 'request'); assert.match(e.stack, /production\.test/); assert.ok(!text.includes(path.join(__dirname, '../..')), 'no folder names of this computer'); assert.ok(!text.includes(sid));
  assert.equal((await fetch(`${base}/%E0%A4%A`)).status, 400, 'an address that can\'t be read is a wrong question, not a fault');
});

test('a new password for the own account: every login of XploBox with it keeps working', async () => {
  const other = await loginAt(base), host = I.connections.get(sid).config.host;
  assert.equal((await call('/api/users/set-password', { name: 'admin', password: 'Str0ng-pass-9' })).status, 200);
  for (const id of [sid, other]) assert.equal(I.connections.get(id).config.password, 'Str0ng-pass-9', 'used when the connection has to be opened again');
  assert.equal((await call('/api/users/set-password', { name: 'admin', password: 'short' })).status, 400); assert.equal(I.connections.get(sid).config.password, 'Str0ng-pass-9'); assert.ok(host);
  await call('/api/users/set-password', { name: 'admin', password: 'test-test' });
  I.endSession(other);
});

test('a router that is switched off does not lock its owner out; wrong passwords still do', async () => {
  const go = (b) => fetch(`${base}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: 'x', ...b }) }).then(async r => ({ status: r.status, body: await r.json() }));
  for (let i = 0; i < 12; i++) { const r = await go({ host: '127.0.0.1', port: 1 }); assert.equal(r.status, 502); assert.match(r.body.error, /refused the connection/); }
  const last = []; for (let i = 0; i < 9; i++) last.push((await go({ host: '127.0.0.1', port: router.port })).status); assert.deepEqual(last, [...Array(8).fill(401), 429]);
});

test('the page is sent compressed, once per version, and never the project folder', async () => {
  const page = await fetch(`${base}/`), html = await page.text(); assert.equal(page.headers.get('content-encoding'), 'gzip'); assert.match(page.headers.get('content-security-policy'), /default-src 'self'/); assert.match(html, /react-dom\.production\.min\.js\?v=\d/);
  const app = await fetch(`${base}/app.js`), etag = app.headers.get('etag'), text = await app.text(); assert.ok(text.length > 500000); assert.ok(Number(app.headers.get('content-length')) < text.length / 4);
  assert.equal((await fetch(`${base}/app.js`, { headers: { 'if-none-match': etag, 'cache-control': 'max-age=0' } })).status, 304);
  // The page names its scripts with a number that follows their text: those a browser keeps for good.
  const boot = html.match(/\/boot\.js\?v=[0-9a-f]{12}/)[0], kept = await fetch(base + boot), first = await kept.text();
  assert.match(kept.headers.get('cache-control'), /immutable/); assert.equal((await fetch(`${base}/boot.js`)).headers.get('cache-control'), 'no-cache'); assert.equal((await fetch(`${base}/boot.js?v=1`)).headers.get('cache-control'), 'no-cache');
  const urdu = first.match(/lang-|\/app\.js\?v=[0-9a-f]{12}/g); assert.ok(urdu.length >= 1); assert.ok(!text.includes('\u0632\u0628\u0627\u0646 \u0645\u06cc\u06ba'), 'languages are not in the program');
  assert.ok((await (await fetch(`${base}/lang-ur.js`)).text()).length > 50000); assert.match(await (await fetch(`${base}/lang-xx.js`)).text(), /<!DOCTYPE html>/i);
  const raw = (enc) => new Promise(r => require('http').get(`${base}/app.js`, { headers: { 'accept-encoding': enc } }, x => { let n = 0; x.on('data', d => { n += d.length; }); x.on('end', () => r({ enc: x.headers['content-encoding'], n })); }));
  let br; for (let i = 0; i < 100; i++) { br = await raw('gzip, br'); if (br.enc === 'br') break; await new Promise(r => setTimeout(r, 100)); }
  const gz = await raw('gzip'); assert.equal(br.enc, 'br'); assert.equal(gz.enc, 'gzip'); assert.ok(br.n < gz.n, `${br.n} < ${gz.n}`);
  const plain = await new Promise(r => require('http').get(`${base}/vendor/react.production.min.js`, x => { x.resume(); r(x); })); assert.equal(plain.headers['content-encoding'], undefined); assert.match(plain.headers['content-type'], /javascript/);
  for (const p of ['/server-enhanced.js', '/errors.log', '/known-routers.json', '/index.html', '/dist/app.js']) assert.match((await (await fetch(base + p)).text()).slice(0, 200), /<!DOCTYPE html>/i, p);
});

test('files: complete or not at all; a damaged one is kept and not trusted', () => {
  const f = path.join(DATA, 'sub', 'x.json'); writePrivate(f, '{"a":1}'); writePrivate(f, '{"a":2}'); assert.deepEqual(readJson(f), { a: 2 }); assert.deepEqual(fs.readdirSync(path.dirname(f)), ['x.json']);
  fs.writeFileSync(f, '{"a":'); assert.equal(readJson(f), null); assert.ok(fs.existsSync(`${f}.damaged`)); assert.equal(readJson(f), null);
  fs.writeFileSync(f, '[1]'); assert.equal(readJson(f), null);
});

test('problem report: what a developer needs, and nothing about the network', async () => {
  router.config._answers['/system identity print'] = '  name: Smith family\n';
  const conn = I.connections.get(sid), real = conn._executeRaw;
  conn._executeRaw = async (c, ...a) => (/^\/ip dns static add/.test(c) ? 'failure: vpn.smith.example at 203.0.113.9 (AA:BB:CC:00:00:01) refused "Smith"' : real.call(conn, c, ...a));
  try { assert.notEqual((await call('/api/dns/static/add', { name: 'secret-name.lan', address: '192.168.88.9' })).status, 200); }
  finally { conn._executeRaw = real; }
  const { status, body } = await call('/api/problem-report'); assert.equal(status, 200);
  assert.match(body.text, /^XploBox problem report/); assert.match(body.text, /RouterOS 7\.16\.1.*connected by ssh/); assert.match(body.text, /Errors inside XploBox: \d/); assert.match(body.text, /TypeError|Cannot read properties/);
  assert.match(body.text, /\/api\/dns\/static\/add/); assert.match(body.text, /\/ip dns static add: /);
  for (const x of ['Smith', 'smith', '203.0.113.9', '192.168.88.9', 'AA:BB:CC', '127.0.0.1', 'secret-name', os.homedir()]) assert.ok(!body.text.includes(x), `${x} is in the report:\n${body.text}`);
  delete router.config._answers['/system identity print'];

  assert.equal(anonymous('at 10:20:30 from 2001:db8::5 and fe80::1/64, mail a.b@example.com'), 'at 10:20:30 from (address) and (address), mail (e-mail)');
  assert.equal(anonymous('getaddrinfo ENOTFOUND vpn.example.com; conn.execute is not a function'), 'getaddrinfo ENOTFOUND (name); conn.execute is not a function');
  assert.equal(menuOf('/ip firewall filter add chain=input comment="x"'), '/ip firewall filter add'); assert.equal(menuOf('/ip route remove [find comment="x"]'), '/ip route remove'); assert.equal(menuOf('{ :local a 1 }'), '(script)');
});

test('NAT: a rule that would catch all traffic is refused', async () => {
  const add = (b) => call('/api/nat/add', b), rules = () => router.config['/ip firewall nat'].length, n = rules();
  for (const [b, why] of [[{ chain: 'dstnat', action: 'redirect' }, /catch all traffic/], [{ chain: 'dstnat', action: 'dst-nat', toAddresses: '192.168.88.10' }, /catch all traffic/], [{ chain: 'dstnat', action: 'dst-nat', protocol: 'tcp', dstPort: '80' }, /address of the device/],
    [{ chain: 'srcnat', action: 'dst-nat', protocol: 'tcp', dstPort: '80', toAddresses: '192.168.88.10' }, /chain dstnat only/], [{ chain: 'dstnat', action: 'masquerade' }, /chain srcnat only/]]) { const r = await add(b); assert.equal(r.status, 400, JSON.stringify(b)); assert.match(r.body.error, why); }
  assert.equal(rules(), n);
  assert.equal((await add({ chain: 'dstnat', action: 'dst-nat', inInterface: 'ether1', toAddresses: '192.168.88.10' })).status, 200, 'everything from one port to one device is a choice');
  assert.equal((await add({ chain: 'srcnat', action: 'masquerade', outInterface: 'ether1' })).status, 200); assert.equal(router.config['/ip firewall nat'].at(-1)['out-interface'], 'ether1');
  router.config['/ip firewall nat'].splice(-2);
});
