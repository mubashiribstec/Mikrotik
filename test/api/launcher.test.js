'use strict';
// The start-up rules of the packaged program, run from source (packaging/smoke.js tests the exe).
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const { parseArgs } = require('../../lib/launcher.js');
const { userDataDir } = require('../../lib/runtime.js');
const { createAiStore } = require('../../lib/ai-store.js');

const LAUNCHER = path.join(__dirname, '../../lib/launcher.js');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xb-launch-'));
const started = [];
after(() => { for (const c of started) if (c.exitCode === null) c.kill('SIGKILL'); fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });

function run(dir, ...args) {
  const c = spawn(process.execPath, [LAUNCHER, '--no-browser', ...args], { env: { ...process.env, XPLOBOX_DATA_DIR: dir, HOST: '0.0.0.0' } });
  started.push(c); c.log = '';
  c.stdout.on('data', d => { c.log += d; }); c.stderr.on('data', d => { c.log += d; });
  c.done = new Promise(r => c.on('close', r));
  c.ready = (async () => { for (let i = 0; i < 200 && c.exitCode === null && !/To stop XploBox/.test(c.log); i++) await new Promise(r => setTimeout(r, 50)); return c; })();
  return c;
}
const freePort = () => new Promise(r => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });

test('20b: options', () => {
  assert.deepEqual(parseArgs([]), { browser: true, lan: false, port: null, action: 'start' });
  assert.equal(parseArgs(['--port=5000']).port, 5000);
  for (const bad of [['--port'], ['--port', '0'], ['--port', '70000'], ['--port', '1;x'], ['--lna']]) assert.throws(() => parseArgs(bad));
});

test('20d: settings live in the per-user folder, never beside the program', () => {
  assert.equal(userDataDir({ APPDATA: 'C:\\Users\\a\\AppData\\Roaming' }, 'win32'), 'C:\\Users\\a\\AppData\\Roaming\\XploBox');
  assert.equal(userDataDir({ XDG_CONFIG_HOME: '/x' }, 'linux'), path.join('/x', 'xplobox'));
});

test('20b: two starts at the same moment give one server; --stop stops it; a crash leaves no lock', async () => {
  const dir = path.join(tmp, 'a'), port = String(await freePort());
  const both = [run(dir, '--port', port), run(dir, '--port', port)];
  await Promise.all(both.map(c => c.ready));
  const servers = both.filter(c => /To stop XploBox/.test(c.log)), others = both.filter(c => /already running/.test(c.log));
  assert.equal(servers.length, 1, both.map(c => c.log).join('\n---\n')); assert.equal(others.length, 1);
  assert.match(servers[0].log, /Local-only mode/);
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

test('21a: Windows protects the AI key with DPAPI and can read it back', { skip: process.platform !== 'win32' }, () => {
  const dir = path.join(tmp, 'c');
  createAiStore(dir, {}).save({ provider: 'groq', model: 'm', key: 'win-key-123456789' });
  assert.ok(!fs.readFileSync(path.join(dir, 'ai-config.json'), 'utf8').includes('win-key'));
  const back = createAiStore(dir, {}).load(); assert.equal(back.key, 'win-key-123456789'); assert.equal(back.keyMethod, 'dpapi');
});
