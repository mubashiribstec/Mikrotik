'use strict';
// The start-up rules of the packaged program, run from source (packaging/smoke.js tests the exe).
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const { parseArgs, adopt } = require('../../lib/launcher.js');
const { userDataDir } = require('../../lib/runtime.js');
const { createAiStore } = require('../../lib/ai-store.js');
const { findBrowser, windowArgs, lockHeld } = require('../../lib/app-window.js');
const { startMockRouter } = require('../mock-router.js');

const LAUNCHER = path.join(__dirname, '../../lib/launcher.js');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xb-launch-'));
const started = [];
after(() => { for (const c of started) if (c.exitCode === null) c.kill('SIGKILL'); fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });

const run = (dir, ...args) => launch(dir, {}, '--no-browser', ...args);
function launch(dir, env, ...args) {
  const c = spawn(process.execPath, [LAUNCHER, ...args], { env: { ...process.env, XPLOBOX_DATA_DIR: dir, HOST: '0.0.0.0', ...env } });
  started.push(c); c.log = '';
  c.stdout.on('data', d => { c.log += d; }); c.stderr.on('data', d => { c.log += d; });
  c.done = new Promise(r => c.on('close', r));
  c.ready = (async () => { for (let i = 0; i < 200 && c.exitCode === null && !/To stop XploBox/.test(c.log); i++) await new Promise(r => setTimeout(r, 50)); return c; })();
  return c;
}
const freePort = () => new Promise(r => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });

test('20b: options', () => {
  assert.deepEqual(parseArgs([]), { browser: true, window: false, lan: false, port: null, action: 'start' });
  assert.equal(parseArgs(['--port=5000']).port, 5000); assert.equal(parseArgs(['--window']).window, true); assert.equal(parseArgs(['--window', '--browser']).window, false);
  for (const bad of [['--port'], ['--port', '0'], ['--port', '70000'], ['--port', '1;x'], ['--lna']]) assert.throws(() => parseArgs(bad));
});

test('20d: settings live in the per-user folder, never beside the program', () => {
  assert.equal(userDataDir({ APPDATA: 'C:\\Users\\a\\AppData\\Roaming' }, 'win32'), 'C:\\Users\\a\\AppData\\Roaming\\XploBox');
  assert.equal(userDataDir({ XDG_CONFIG_HOME: '/x' }, 'linux'), path.join('/x', 'xplobox'));
});

test('the first start of the program takes over the settings of an installation from source, once', () => {
  const from = path.join(tmp, 'source'), to = path.join(tmp, 'program'); fs.mkdirSync(path.join(from, 'routers'), { recursive: true }); fs.mkdirSync(to);
  for (const f of ['known-routers.json', 'ai-secret.key', 'routers/a.json', 'network.json', 'xplobox.log']) fs.writeFileSync(path.join(from, f), f);
  assert.deepEqual(adopt(to, from), ['known-routers.json', 'ai-secret.key', 'routers']);
  assert.deepEqual(fs.readdirSync(to).sort(), ['ai-secret.key', 'known-routers.json', 'routers']); // never: open to the network
  assert.equal(fs.readFileSync(path.join(to, 'routers/a.json'), 'utf8'), 'routers/a.json');
  fs.writeFileSync(path.join(to, 'known-routers.json'), 'mine'); assert.deepEqual(adopt(to, from), []); assert.equal(fs.readFileSync(path.join(to, 'known-routers.json'), 'utf8'), 'mine');
  assert.deepEqual(adopt(to, path.join(tmp, 'nothing here')), []);
});

test('20b: two starts at the same moment give one server; --stop stops it; a crash leaves no lock', async () => {
  const dir = path.join(tmp, 'a'), port = String(await freePort());
  const both = [run(dir, '--port', port), run(dir, '--port', port)];
  await Promise.all(both.map(c => c.ready));
  const servers = both.filter(c => /To stop XploBox/.test(c.log)), others = both.filter(c => /already running/.test(c.log));
  assert.equal(servers.length, 1, both.map(c => c.log).join('\n---\n')); assert.equal(others.length, 1);
  assert.match(servers[0].log, /Other devices cannot open it/);
  const stop = run(dir, '--stop'); await stop.done; assert.match(stop.log, /was stopped/); await servers[0].done;

  const crash = await run(dir).ready; assert.match(crash.log, new RegExp(`localhost:${port}`)); // remembered port
  crash.kill('SIGKILL'); await crash.done; assert.ok(fs.existsSync(path.join(dir, 'running.json')));
  const next = await run(dir).ready; assert.match(next.log, /To stop XploBox/);
  const stop2 = run(dir, '--stop'); await stop2.done; assert.match(stop2.log, /was stopped/);
  const stop3 = run(dir, '--stop'); await stop3.done; assert.match(stop3.log, /is not running/);
});

test('20b: another program that answers on the remembered port is not taken for XploBox', async () => {
  const dir = path.join(tmp, 'b'); fs.mkdirSync(dir);
  const srv = require('http').createServer((q, s) => s.end('{"status":"ok"}')); await new Promise(r => srv.listen(0, '127.0.0.1', r));
  fs.writeFileSync(path.join(dir, 'running.json'), JSON.stringify({ pid: process.pid, id: 'x'.repeat(32), port: srv.address().port }));
  const stop = run(dir, '--stop'); await stop.done; assert.match(stop.log, /is not running/); // and this process was not killed
  srv.close();
});

test('20b: --stop never ends another program that got the number of the ended XploBox', async () => {
  const dir = path.join(tmp, 'reused'); fs.mkdirSync(dir);
  const other = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)']); started.push(other);
  // Answers like XploBox, and is gone after the stop request; its number now belongs to the other program.
  const srv = require('http').createServer((q, s) => { s.setHeader('connection', 'close'); s.end(q.url === '/api/health' ? '{"instance":true}' : '{"stopping":true}'); if (q.url === '/api/stop') srv.close(); });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  fs.writeFileSync(path.join(dir, 'running.json'), JSON.stringify({ pid: other.pid, id: 'y'.repeat(32), port: srv.address().port }));
  const stop = run(dir, '--stop'); await stop.done;
  assert.match(stop.log, /was stopped/); assert.equal(other.exitCode, null); assert.equal(other.signalCode, null);
  assert.ok(!fs.existsSync(path.join(dir, 'running.json')));
});

test('21a: Windows protects the AI key with DPAPI and can read it back', { skip: process.platform !== 'win32' }, () => {
  const dir = path.join(tmp, 'c');
  createAiStore(dir, {}).save({ provider: 'groq', model: 'm', key: 'win-key-123456789' });
  assert.ok(!fs.readFileSync(path.join(dir, 'ai-config.json'), 'utf8').includes('win-key'));
  const back = createAiStore(dir, {}).load(); assert.equal(back.key, 'win-key-123456789'); assert.equal(back.keyMethod, 'dpapi');
});

test('own window: Edge first, then Chrome; a profile of its own, no first-run pages', () => {
  const env = { 'ProgramFiles(x86)': 'C:\\P86', ProgramFiles: 'C:\\P', LOCALAPPDATA: 'C:\\U' };
  const edge = 'C:\\P86\\Microsoft\\Edge\\Application\\msedge.exe', chrome = 'C:\\U\\Google\\Chrome\\Application\\chrome.exe';
  assert.equal(findBrowser(env, 'win32', f => [edge, chrome].includes(f)), edge);
  assert.equal(findBrowser(env, 'win32', f => f === chrome), chrome);
  assert.equal(findBrowser(env, 'win32', () => false), null);
  const a = windowArgs('/d', 'http://localhost:4444', '');
  assert.ok(a.includes('--app=http://localhost:4444') && a.includes('--user-data-dir=/d') && a.includes('--no-first-run')); assert.ok(!a.some(x => x.startsWith('--window-size')));
  assert.equal(lockHeld(path.join(tmp, 'nothing')), false);
});

// A stand-in for the browser: takes the lock like Chromium, hands over when it is already open, and
// ends when the test "closes the window". GitHub's Windows machine does the same with the real Edge.
const FAKE = `#!${process.execPath}
const fs = require('fs'), path = require('path'), dir = process.argv.find(a => a.startsWith('--user-data-dir=')).slice(16), lock = path.join(dir, 'SingletonLock');
fs.appendFileSync(path.join(dir, '..', 'opened.txt'), process.argv.find(a => a.startsWith('--app=')).slice(6) + '\\n');
try { process.kill(Number(fs.readlinkSync(lock).replace(/^.*-/, '')), 0); process.exit(0); } catch {}
fs.rmSync(lock, { force: true }); fs.symlinkSync('here-' + process.pid, lock);
setInterval(() => { if (fs.existsSync(path.join(dir, 'close'))) { fs.rmSync(path.join(dir, 'close')); fs.rmSync(lock); process.exit(0); } }, 50);
setTimeout(() => process.exit(0), 60000);
`;
const later = (ms) => new Promise(r => setTimeout(r, ms));
const until = async (what, ms = 8000) => { for (const end = Date.now() + ms; Date.now() < end;) { if (what()) return true; await later(50); } return false; };

test('own window: closing it ends XploBox, unless somebody still needs it', { skip: process.platform === 'win32' }, async () => {
  const bin = path.join(tmp, 'bin'), dir = path.join(tmp, 'w'), win = path.join(dir, 'window'); fs.mkdirSync(bin); fs.mkdirSync(dir);
  fs.writeFileSync(path.join(bin, 'microsoft-edge'), FAKE, { mode: 0o755 });
  const env = { PATH: `${bin}:${process.env.PATH}` }, opened = () => { try { return fs.readFileSync(path.join(dir, 'opened.txt'), 'utf8').trim().split('\n'); } catch { return []; } };
  const close = async () => { await later(400); fs.writeFileSync(path.join(win, 'close'), ''); }, start = (...a) => launch(dir, env, ...a);
  const me = () => JSON.parse(fs.readFileSync(path.join(dir, 'running.json'), 'utf8'));
  const port = String(await freePort());

  const first = await start('--window', '--port', port).ready; assert.match(first.log, /close its window/);
  assert.ok(await until(() => lockHeld(win))); assert.deepEqual(opened(), [`http://localhost:${port}`]);
  const hasty = start('--window'); await hasty.done; assert.match(hasty.log, /just opening/); await later(3000); assert.equal(opened().length, 1);
  // "Just opening" lasts 3 seconds from the moment the window was started, which is later on a slow machine.
  let second; for (let i = 0; i < 5; i++) { second = start('--window'); await second.done; if (!/just opening/.test(second.log)) break; assert.equal(opened().length, 1); await later(500); }
  assert.match(second.log, /already running/); assert.ok(await until(() => opened().length === 2)); assert.equal(first.exitCode, null);
  // The second double-click was a moment ago: a window that is still on its way must find the program.
  await close(); assert.ok(await until(() => !lockHeld(win))); await later(1000); assert.equal(first.exitCode, null);
  await start('--stop').done; await first.done;

  const again = await start('--window').ready; assert.ok(await until(() => lockHeld(win)));
  await close(); assert.ok(await until(() => again.exitCode !== null), 'closing the window did not end XploBox'); assert.equal(again.exitCode, 0); assert.ok(!fs.existsSync(path.join(dir, 'running.json')));

  // A page in another browser is still open.
  const page = await start('--window').ready; assert.ok(await until(() => lockHeld(win)));
  const ws = new (require('ws'))(`ws://127.0.0.1:${me().port}/ws`); await new Promise((r, no) => { ws.on('open', r); ws.on('error', no); });
  await close(); await later(1500); assert.equal(page.exitCode, null); ws.close(); assert.ok(await until(() => page.exitCode !== null), 'still running with no page open');

  // Started for the background (sign-in to Windows): stays without a window.
  const quiet = await start('--no-browser').ready; const look = start('--window'); await look.done; assert.ok(lockHeld(win));
  await close(); await later(1500); assert.equal(quiet.exitCode, null);
  await start('--stop').done; await quiet.done;
});

test('own window: no suitable browser means the normal one; the page can stop the program', { skip: process.platform === 'win32' }, async () => {
  const bin = path.join(tmp, 'bin2'), dir = path.join(tmp, 'n'); fs.mkdirSync(bin); fs.mkdirSync(dir);
  fs.writeFileSync(path.join(bin, 'xdg-open'), `#!${process.execPath}\nrequire('fs').writeFileSync(${JSON.stringify(path.join(dir, 'normal.txt'))}, process.argv[2]);`, { mode: 0o755 });
  const router = await startMockRouter({ port: 0 });
  try {
    const c = await launch(dir, { PATH: bin }, '--window', '--port', String(await freePort())).ready; assert.ok(await until(() => fs.existsSync(path.join(dir, 'normal.txt'))));
    const base = `http://127.0.0.1:${JSON.parse(fs.readFileSync(path.join(dir, 'running.json'), 'utf8')).port}`;
    const call = async (p, body, h = {}) => { const r = await fetch(base + p, { method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', ...h }, body: body && JSON.stringify(body) }); return { status: r.status, body: await r.json() }; };
    const L = { host: '127.0.0.1', port: router.port, username: 'admin', password: 'test', connectionType: 'ssh' };
    let r = await call('/api/login', L); r = await call('/api/login', { ...L, acceptFingerprint: r.body.hostKey.fingerprint }); assert.equal(r.status, 200, JSON.stringify(r.body));
    const h = { 'x-session-id': r.body.sessionId };
    assert.equal((await call('/api/app-info', null, h)).body.canStop, true);
    assert.equal((await call('/api/window', {}, h)).status, 404); assert.equal((await call('/api/app/stop', {})).status, 401);
    assert.equal((await call('/api/app/stop', {}, h)).status, 200); assert.ok(await until(() => c.exitCode !== null)); assert.equal(c.exitCode, 0);
  } finally { router.close(); }
});
