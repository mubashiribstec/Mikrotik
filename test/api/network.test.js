// Other devices on the network: encrypted, on the same port, with a certificate XploBox makes itself.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto'), fs = require('fs'), net = require('net'), os = require('os'), path = require('path'), tls = require('tls');
const https = require('https'), http = require('http'), { execFileSync } = require('child_process');
const WebSocket = require('ws');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xb-net-'));
process.env.XPLOBOX_DATA_DIR = dir; process.env.XPLOBOX_API_RATE_LIMIT = '100000';
const { createCertificate, loadCertificate } = require('../../lib/self-cert.js');
const { createNetworkAccess, lanAddresses } = require('../../lib/network-access.js');
const { startMockRouter } = require('../mock-router.js');
const app = require('../../server-enhanced.js');

const DAY = 86400000, lan = lanAddresses()[0], skip = lan ? false : 'this computer has no network address';
let srv, port, router, fingerprint;
const ask = (url, { method = 'GET', headers = {}, body, port: p = port, ...more } = {}) => new Promise((yes, no) => {
  const u = new URL(url), mod = u.protocol === 'https:' ? https : http;
  const req = mod.request({ host: u.hostname, port: u.port || p, path: u.pathname + u.search, method, headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...headers }, rejectUnauthorized: false, agent: false, ...more }, (res) => {
    const cert = res.socket.getPeerCertificate ? res.socket.getPeerCertificate() : null, all = []; res.on('data', d => all.push(d)); res.on('end', () => { const text = Buffer.concat(all).toString(); let json = null; try { json = JSON.parse(text); } catch { /* a page */ } yes({ status: res.statusCode, headers: res.headers, text, json, cert }); });
  });
  req.on('error', no); req.end(body ? JSON.stringify(body) : undefined);
});
before(async () => { router = await startMockRouter({ port: 0 }); srv = await app.start(0, '0.0.0.0', { quiet: true }); port = srv.address().port; });
after(() => { srv.close(); srv.closeAllConnections(); router.close(); setTimeout(() => process.exit(process.exitCode || 0), 200).unref(); });

test('certificate: correct for other programs too, new when it runs out or is damaged', () => {
  const now = Date.now(), { cert, key } = createCertificate({ names: ['localhost', 'my-pc.local'], ips: ['127.0.0.1', '192.168.88.10', 'fe80::1'], now }), x = new crypto.X509Certificate(cert);
  assert.ok(x.verify(x.publicKey)); assert.ok(x.checkPrivateKey(crypto.createPrivateKey(key))); assert.equal(x.ca, false); assert.match(x.subject, /CN=XploBox/);
  assert.equal(x.checkIP('192.168.88.10'), '192.168.88.10'); assert.equal(x.checkIP('192.168.88.11'), undefined); assert.equal(x.checkHost('my-pc.local'), 'my-pc.local'); assert.match(x.subjectAltName, /FE80:0:0:0:0:0:0:1/);
  assert.ok(Date.parse(x.validTo) - now < 825 * DAY && Date.parse(x.validTo) - now > 800 * DAY); assert.ok(Date.parse(x.validFrom) < now);
  const late = new crypto.X509Certificate(createCertificate({ now: Date.UTC(2049, 5, 1) }).cert); assert.equal(new Date(late.validTo).getUTCFullYear(), 2051); // the way years are written changes in 2050
  try { const out = execFileSync('openssl', ['x509', '-noout', '-text'], { input: cert, stdio: ['pipe', 'pipe', 'pipe'] }).toString(); assert.match(out, /Version: 3/); assert.match(out, /TLS Web Server Authentication/); assert.match(out, /CA:FALSE/); } catch (e) { if (e.code !== 'ENOENT') throw e; }

  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'xb-cert-')), names = ['localhost'], ips = ['127.0.0.1'], a = loadCertificate(d, { names, ips });
  assert.equal(loadCertificate(d, { names, ips: ['10.0.0.9'] }).fingerprint, a.fingerprint, 'another address is no reason for another certificate');
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(d, 'page-key.pem')).mode & 0o777, 0o600);
  assert.notEqual(loadCertificate(d, { names, ips, now: Date.now() + 800 * DAY }).fingerprint, a.fingerprint);
  fs.writeFileSync(path.join(d, 'page-cert.pem'), 'x'); const b = loadCertificate(d, { names, ips }); assert.notEqual(b.fingerprint, a.fingerprint);
  fs.writeFileSync(path.join(d, 'page-key.pem'), createCertificate().key); assert.notEqual(loadCertificate(d, { names, ips }).fingerprint, b.fingerprint, 'a key that does not fit');
});

test('from the network: plain is sent on to encrypted, and no password is taken plain', { skip }, async () => {
  const page = await ask(`http://${lan}/some?x=1`, { headers: { host: `${lan}:${port}` } }); assert.equal(page.status, 308); assert.equal(page.headers.location, `https://${lan}:${port}/some?x=1`);
  const login = { method: 'POST', body: { host: '127.0.0.1', port: router.port, username: 'admin', password: 'test' } };
  const plain = await ask(`http://${lan}/api/login`, login); assert.equal(plain.status, 426); assert.match(plain.json.error, /https/); assert.equal((await ask(`http://${lan}/api/health`)).status, 200);

  const safe = await ask(`https://${lan}/`); assert.equal(safe.status, 200); assert.match(safe.text, /<!DOCTYPE html>/i); fingerprint = safe.cert.fingerprint256; assert.equal(fingerprint, app._internals.network.status().fingerprint);
  let r = await ask(`https://${lan}/api/login`, login); assert.equal(r.status, 409); r = await ask(`https://${lan}/api/login`, { ...login, body: { ...login.body, acceptFingerprint: r.json.hostKey.fingerprint } }); assert.equal(r.status, 200, r.text);
  const id = r.json.sessionId; assert.equal((await ask(`https://${lan}/api/interfaces`, { headers: { 'x-session-id': id } })).status, 200); assert.equal((await ask(`http://${lan}/api/interfaces`, { headers: { 'x-session-id': id } })).status, 426);
  // Much more than one packet, in both directions.
  assert.ok((await ask(`https://${lan}/app.js`)).text.length > 500000); assert.equal((await ask(`https://${lan}/api/nothing`, { method: 'POST', body: { x: 'y'.repeat(300000) } })).status, 404);

  const talk = (url) => new Promise((yes) => { const ws = new WebSocket(url, { rejectUnauthorized: false, origin: url.replace('ws', 'http').replace('/ws', '') }), got = []; ws.on('open', () => ws.send(JSON.stringify({ action: 'auth', sessionId: id }))); ws.on('message', m => { got.push(JSON.parse(m).type); ws.close(); }); ws.on('close', (code) => yes({ got, code })); ws.on('error', () => yes({ got, code: 0 })); });
  assert.deepEqual((await talk(`wss://${lan}:${port}/ws`)).got, ['auth-ok']); assert.deepEqual(await talk(`ws://${lan}:${port}/ws`), { got: [], code: 4003 });
  assert.deepEqual((await talk(`ws://127.0.0.1:${port}/ws`)).got, ['auth-ok']);
});

test('this computer, Docker and a proxy that encrypts stay as they were', { skip }, async () => {
  assert.equal((await ask('http://127.0.0.1/')).status, 200); assert.equal((await ask('https://127.0.0.1/')).status, 200);
  assert.equal((await ask(`http://${lan}/`, { headers: { host: `localhost:${port}` } })).status, 200, 'the published port of a container, opened as localhost');
  assert.equal((await ask(`http://${lan}/`, { headers: { host: `${lan}:${port}`, 'x-forwarded-proto': 'https' } })).status, 200);
  // What comes through a proxy on this computer did not start on this computer.
  assert.equal((await ask('http://127.0.0.1/api/discover', { headers: { 'x-forwarded-for': '198.51.100.7' } })).status, 401);
});

test('one port for both: slow, silent and broken visitors do no harm', { skip }, async () => {
  const say = (data, wait = 300) => new Promise((yes) => { const s = net.connect(port, lan), all = []; s.on('data', d => all.push(d)); s.on('error', () => {}); s.on('close', () => yes(Buffer.concat(all).toString())); s.on('connect', async () => { for (const d of data) { s.write(d); await new Promise(r => setTimeout(r, 30)); } setTimeout(() => s.end(), wait); }); });
  assert.match(await say(['G', 'ET /api/health HTTP/1.1\r\nHo', `st: ${lan}\r\nConnection: close\r\n\r\n`]), /^HTTP\/1\.1 200/); // letter by letter
  await say([]); await say([Buffer.from([22, 3, 1, 0, 5, 1, 2, 3, 4, 5])]); await say(['\x00\x01\x02garbage\r\n\r\n']);
  const all = await Promise.all(Array.from({ length: 40 }, (_, i) => ask(`${i % 2 ? 'https' : 'http'}://${lan}/api/health`))); assert.ok(all.every(r => r.status === 200));
  const old = await new Promise(yes => { const s = tls.connect({ port, host: lan, rejectUnauthorized: false, maxVersion: 'TLSv1.1', minVersion: 'TLSv1' }, () => yes('connected')); s.on('error', () => yes('refused')); }); assert.equal(old, 'refused');
});

test('the switch: opens and closes other addresses while XploBox runs, and is remembered', { skip }, async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'xb-share-')), express = require('express'), a = express(); let now = [lan];
  const make = async () => { const main = http.createServer(a), n = createNetworkAccess({ app: a, main, attach() {}, dataDir: d, hostnameOf: h => String(h).split(':')[0], addresses: () => now, lookEveryMs: 50 }); await new Promise(r => main.listen(0, '127.0.0.1', r)); await n.started(main.address().port, false); return { main, n, port: main.address().port }; };
  let nets; a.use((req, res, next) => nets.redirect(req, res, next)); a.get('/', (req, res) => res.send('hello'));
  let x = await make(); nets = x.n; const closed = (p) => ask(`https://${lan}/`, { port: p }).then(() => false, () => true);
  assert.ok(await closed(x.port)); assert.equal(x.n.status().on, false); assert.deepEqual(x.n.status().urls, []);
  await x.n.share(true); assert.deepEqual(x.n.status().urls, [`https://${lan}:${x.port}`]); assert.equal((await ask(`https://${lan}/`, { port: x.port })).text, 'hello'); assert.equal((await ask(`http://${lan}/`, { port: x.port })).status, 308);
  now = []; for (let i = 0; i < 40 && x.n.status().urls.length; i++) await new Promise(r => setTimeout(r, 25)); assert.ok(await closed(x.port)); assert.match(x.n.status().problem, /no network address/); now = [lan];
  for (let i = 0; i < 40 && !x.n.status().urls.length; i++) await new Promise(r => setTimeout(r, 25)); assert.equal((await ask(`https://${lan}/`, { port: x.port })).status, 200, 'back after the cable was out');
  x.n.stop(); x.main.close(); x.main.closeAllConnections(); x = await make(); nets = x.n; assert.equal(x.n.status().on, true, 'after a restart'); await x.n.share(false); assert.ok(await closed(x.port)); x.n.stop();
  // Somebody else has the port on the network address.
  const other = net.createServer().listen(0, lan); await new Promise(r => other.once('listening', r)); x.main.close(); x.main.closeAllConnections();
  const main = http.createServer(a), n = createNetworkAccess({ app: a, main, attach() {}, dataDir: d, hostnameOf: h => h, addresses: () => [lan] }); await n.started(other.address().port, false); await n.share(true); assert.match(n.status().problem, /used by another program/); assert.deepEqual(n.status().urls, []); n.stop(); other.close();
});
