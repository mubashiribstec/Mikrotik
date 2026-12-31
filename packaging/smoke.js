/*
 * Tests the BUILT program: node packaging/smoke.js build/XploBox.exe
 * Starts it as a user would, logs in to the mock router over SSH, reads data, checks the
 * second start, and stops it.
 */
'use strict';

const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const { startMockRouter } = require('../test/mock-router.js');

const exe = path.resolve(process.argv[2] || 'build/xplobox');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const step = (t) => console.log(`ok  ${t}`);

(async () => {
  // A copy in an empty folder: nothing from the project can be found by accident.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'xplobox-smoke-'));
  const prog = path.join(home, path.basename(exe)); fs.copyFileSync(exe, prog); fs.chmodSync(prog, 0o755);
  const appdata = path.join(home, 'Roaming'), env = { ...process.env, APPDATA: appdata, XDG_CONFIG_HOME: appdata, HOST: '0.0.0.0', NODE_OPTIONS: '--no-such-option' };
  delete env.XPLOBOX_DATA_DIR;
  const data = path.join(appdata, process.platform === 'win32' ? 'XploBox' : 'xplobox');
  const run = (...a) => { const r = spawnSync(prog, a, { env, encoding: 'utf8', timeout: 30000 }); return { code: r.status, out: `${r.stdout}${r.stderr}` }; };
  const router = await startMockRouter({ port: 0 });
  const blocker = net.createServer().listen(0, '127.0.0.1'); await new Promise(r => blocker.once('listening', r));
  const taken = blocker.address().port;
  let child, log = '';
  try {
    assert.equal(run('--version').out.trim(), require('../package.json').version); step('--version');
    const lic = run('--licenses').out; for (const n of ['Node.js', 'ssh2', 'express', 'ws ', 'qrcode', 'react']) assert.ok(lic.includes(n), `licence of ${n}`); step('--licenses');
    const bad = run('--nonsense'); assert.equal(bad.code, 1); assert.match(bad.out, /Unknown option/); step('unknown option refused; its text can be read by other programs');
    if (process.platform === 'win32') { const b = fs.readFileSync(prog), pe = b.readUInt32LE(0x3c); assert.equal(b.readUInt16LE(pe + 24 + 68), 2); step('a window program: Windows opens no console'); }

    const t0 = Date.now();
    child = spawn(prog, ['--no-browser', '--port', String(taken)], { env, cwd: home });
    child.stdout.on('data', d => { log += d; }); child.stderr.on('data', d => { log += d; });
    for (let i = 0; i < 150 && !/To stop XploBox/.test(log); i++) { if (child.exitCode !== null) break; await sleep(200); }
    assert.match(log, /To stop XploBox/, `did not start:\n${log}`);
    const me = JSON.parse(fs.readFileSync(path.join(data, 'running.json'), 'utf8'));
    step(`started in ${Date.now() - t0} ms on port ${me.port}; data in the per-user folder`);
    assert.notEqual(me.port, taken); assert.match(log, /used by another program/); step('used port: took the next free one');
    assert.match(log, /Other devices cannot open it/);
    const lan = Object.values(os.networkInterfaces()).flat().find(a => a.family === 'IPv4' && !a.internal);
    if (lan) {
      const open = await new Promise(r => { const s = net.connect({ host: lan.address, port: me.port, timeout: 2000 }, () => { s.destroy(); r(true); }); s.on('error', () => r(false)); s.on('timeout', () => { s.destroy(); r(false); }); });
      assert.equal(open, false); step('not reachable on the network address, even with HOST=0.0.0.0 set');
    }

    const base = `http://127.0.0.1:${me.port}`;
    const get = async (p, h) => { const r = await fetch(base + p, { headers: h }); return { status: r.status, type: r.headers.get('content-type') || '', body: Buffer.from(await r.arrayBuffer()) }; };
    const health = await get('/api/health'); assert.equal(health.status, 200); assert.ok(!('instance' in JSON.parse(health.body))); step('/api/health');
    for (const [p, type, min] of [['/', /html/, 500], ['/app.js', /javascript/, 100000], ['/boot.js', /javascript/, 500], ['/lang-ur.js', /javascript/, 50000], ['/vendor/react.production.min.js', /javascript/, 5000], ['/vendor/react-dom.production.min.js', /javascript/, 50000], ['/favicon.ico', /icon/, 1000], ['/brand/xplobox-favicon-32.png', /png/, 300], ['/brand/xplobox-logo-transparent-1024.png', /png/, 1000]]) {
      const r = await get(p); assert.equal(r.status, 200, p); assert.match(r.type, type, p); assert.ok(r.body.length >= min, p);
    }
    step('page, scripts and logo come out of the program file');

    const signIn = async (extra) => { const r = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ host: '127.0.0.1', port: router.port, username: 'admin', password: 'test', ...extra }) }); return { status: r.status, body: await r.json() }; };
    const first = await signIn(); assert.equal(first.status, 409); assert.match(first.body.hostKey.fingerprint, /^SHA256:/); step('asks before trusting a new router key');
    const login = await signIn({ acceptFingerprint: first.body.hostKey.fingerprint }), session = login.body; assert.equal(login.status, 200, JSON.stringify(session)); step('SSH login to the mock router');
    const h = { 'x-session-id': session.sessionId };
    const info = await get('/api/system-stats', h); assert.equal(info.status, 200, String(info.body)); step('reads router data');
    const qr = await fetch(`${base}/api/qr`, { method: 'POST', headers: { ...h, 'content-type': 'application/json' }, body: JSON.stringify({ text: 'hello' }) }); const qrText = await qr.text(); assert.equal(qr.status, 200, qrText); assert.match(qrText, /data:image\/png/); step('QR code');
    await new Promise((resolve, reject) => {
      const WS = require('ws'), ws = new WS(`${base.replace('http', 'ws')}/ws`), t = setTimeout(() => reject(new Error('WebSocket timeout')), 5000);
      ws.on('open', () => ws.send(JSON.stringify({ action: 'auth', sessionId: session.sessionId })));
      ws.on('message', m => { if (JSON.parse(m).type === 'auth-ok') { clearTimeout(t); ws.close(); resolve(); } }); ws.on('error', reject);
    });
    step('live updates (WebSocket)');
    const key = 'smoke-key-123456';
    const save = await fetch(`${base}/api/ai/settings`, { method: 'POST', headers: { ...h, 'content-type': 'application/json' }, body: JSON.stringify({ provider: 'groq', model: 'x', key }) });
    const saved = await save.json(); assert.equal(save.status, 200, JSON.stringify(saved));
    assert.ok(!fs.readFileSync(path.join(data, 'ai-config.json'), 'utf8').includes(key)); if (process.platform === 'win32') assert.equal(saved.keyStorage, 'dpapi'); step(`AI key stored encrypted (${saved.keyStorage || JSON.stringify(saved)})`);

    const second = run('--no-browser'); assert.equal(second.code, 0); assert.match(second.out, /already running/); assert.equal(child.exitCode, null); step('second start finds the running copy');
    for (const f of fs.readdirSync(data)) if (fs.statSync(path.join(data, f)).isFile()) assert.doesNotMatch(fs.readFileSync(path.join(data, f), 'utf8'), /"password"|"test"/, f);
    step(`no router password in the data folder (${fs.readdirSync(data).join(', ')})`);
    // Not spawnSync: on Linux an ended child stays visible until this process gets time to collect it.
    const stop = await new Promise((r) => { const c = spawn(prog, ['--stop'], { env }); let t = ''; c.stdout.on('data', d => { t += d; }); c.stderr.on('data', d => { t += d; }); c.on('close', () => r(t)); });
    assert.match(stop, /was stopped/);
    for (let i = 0; i < 50 && child.exitCode === null && child.signalCode === null; i++) await sleep(100);
    assert.ok(child.exitCode !== null || child.signalCode !== null); assert.ok(!fs.existsSync(path.join(data, 'running.json'))); step('--stop');
    assert.equal(JSON.parse(fs.readFileSync(path.join(data, 'config.json'), 'utf8')).port, taken); step('chosen port remembered');
    assert.deepEqual(fs.readdirSync(home).sort(), ['Roaming', path.basename(exe)].sort()); step('nothing written next to the program');
    console.log('\nSmoke test passed.');
  } catch (e) { console.error(`\nFAILED: ${e.stack}\n--- program output ---\n${log}`); process.exitCode = 1; }
  finally {
    if (child && child.exitCode === null && child.signalCode === null) child.kill();
    blocker.close(); router.close(); await sleep(300);
    try { fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* temp folder */ }
    process.exit();
  }
})();
