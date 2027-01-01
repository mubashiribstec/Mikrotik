'use strict';
// install.sh as a person uses it, in a home folder of its own: first installation, update of an
// earlier one, an older version, the one-line installation, and a new version that does not start.
// npm is replaced by a script that hands out this project's own node_modules (GitHub runs the real one).
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');

const ROOT = path.join(__dirname, '../..'), skip = process.platform === 'win32' && 'for Linux and macOS';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xb install ')), bin = path.join(tmp, 'bin'); // the space is on purpose
const read = (f) => fs.readFileSync(f, 'utf8');
// A person with a home folder of their own.
function person(name) {
  const home = path.join(tmp, name), calls = path.join(home, 'npm-calls'), conf = (f) => path.join(home, '.xplobox', f); fs.mkdirSync(home);
  const sh = (args, more = {}) => new Promise(resolve => {
    const c = spawn('bash', args, { env: { PATH: `${bin}:${process.env.PATH}`, HOME: home, LANG: 'C.UTF-8', ...more.env }, detached: true }); // detached: no keyboard to ask
    let out = ''; c.stdout.on('data', d => { out += d; }); c.stderr.on('data', d => { out += d; }); c.on('exit', code => setTimeout(() => resolve({ code, out }), 50)); c.stdin.on('error', () => {}); c.stdin.end(more.input || '');
  });
  after(() => sh([path.join(ROOT, 'stop.sh')]));
  return { home, conf, sh, pid: () => Number(read(conf('xplobox.pid'))), npmCalls: () => read(calls).split('\n').filter(l => l.startsWith('ci')).length };
}
const freePort = () => new Promise(r => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const up = async (port) => { try { return (await fetch(`http://127.0.0.1:${port}/api/health`)).ok; } catch { return false; } };

// A copy of the program with another version number, without its packages.
function copy(name, version, change) {
  const dir = path.join(tmp, name); fs.mkdirSync(dir);
  for (const f of ['install.sh', 'start.sh', 'stop.sh', 'uninstall.sh', 'server-enhanced.js', 'build.js', 'xplobox-api-integrated.html', 'package-lock.json', 'lib', 'languages', 'assets', 'scripts']) fs.cpSync(path.join(ROOT, f), path.join(dir, f), { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), read(path.join(ROOT, 'package.json')).replace(/"version": "[^"]+"/, `"version": "${version}"`));
  if (change) change(dir);
  return dir;
}
const pack = (dir) => { const f = `${dir}.tar.gz`, r = spawnSync('tar', ['-czf', f, '-C', path.dirname(dir), path.basename(dir)]); assert.equal(r.status, 0); return `file://${encodeURI(f)}`; };

if (!skip) {
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'npm'), `#!/usr/bin/env bash
echo "$*" >> "$HOME/npm-calls"
case "$1" in
  ci) [ -z "\${NPM_FAILS:-}" ] || { echo "npm error network"; exit 1; }; mkdir node_modules; for m in "${ROOT}"/node_modules/*; do ln -s "$m" node_modules/; done ;;
  run) exec node build.js >/dev/null ;;
esac
`, { mode: 0o755 });
  after(() => { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
}

const updates = async () => {
  const { home, conf, sh, pid, npmCalls } = person('home a');
  const port = await freePort(), first = copy('first one', '2.7.0');
  let r = await sh([path.join(first, 'install.sh'), '--port', String(port)]);
  assert.equal(r.code, 0, r.out); assert.match(r.out, /None found: this is a new installation/); assert.match(r.out, /XploBox 2\.7\.0 is ready/); assert.ok(await up(port));
  assert.equal(read(conf('installed')), `version=2.7.0\ndir=${first}\n`); assert.equal(fs.statSync(path.join(home, '.xplobox')).mode & 0o777, 0o700);
  assert.equal(npmCalls(), 1); const old = pid();

  // The same one again: nothing to fetch, and what the person added to the settings stays.
  fs.appendFileSync(conf('xplobox.env'), 'XPLOBOX_SESSION_IDLE_MIN=30\n');
  r = await sh([path.join(first, 'install.sh')]);
  assert.equal(r.code, 0, r.out); assert.match(r.out, /Found version 2\.7\.0 in .*first one\. Your settings are kept/); assert.match(r.out, /did not change/); assert.equal(npmCalls(), 1); assert.notEqual(pid(), old);

  // A new version in another folder finds it, stops it, and takes over the port and the settings.
  fs.writeFileSync(conf('known-routers.json'), '{}'); const second = copy('second', '2.8.0'), before = pid();
  r = await sh([path.join(second, 'install.sh')]);
  assert.equal(r.code, 0, r.out); assert.match(r.out, /Updating XploBox 2\.7\.0 to 2\.8\.0/); assert.match(r.out, /updated: 2\.7\.0 → 2\.8\.0/); assert.match(r.out, /The old folder .*first one is not used any more/);
  assert.ok(await up(port)); assert.throws(() => process.kill(before, 0)); assert.match(read(conf('xplobox.env')), new RegExp(`^PORT=${port}$[\\s\\S]*^XPLOBOX_SESSION_IDLE_MIN=30$`, 'm')); assert.equal(read(conf('xplobox.env')).match(/IDLE_MIN/g).length, 1);
  assert.deepEqual(fs.readdirSync(conf('before-update')).sort(), ['known-routers.json', 'xplobox.env']);

  // An older one does not replace a newer one by accident, and nothing stops meanwhile.
  const running = pid(); r = await sh([path.join(first, 'install.sh')]);
  assert.equal(r.code, 1); assert.match(r.out, /2\.8\.0 is newer than 2\.7\.0/); assert.equal(pid(), running); assert.ok(await up(port));
  // No internet: the same.
  fs.rmSync(path.join(second, 'node_modules/.xplobox-key')); r = await sh([path.join(second, 'install.sh')], { env: { NPM_FAILS: '1' } });
  assert.equal(r.code, 1); assert.match(r.out, /Nothing was changed/); assert.equal(pid(), running); assert.ok(await up(port)); assert.ok(!fs.existsSync(path.join(second, '.xplobox-new')));

  // The menu entry of a desktop, and removing it all.
  r = await sh([path.join(second, 'install.sh'), '--yes'], { env: { XDG_CURRENT_DESKTOP: 'X' } }); assert.equal(r.code, 0, r.out);
  const entry = path.join(home, '.local/share/applications/xplobox.desktop');
  if (process.platform === 'linux') assert.match(read(entry), /^Exec="[^"]*second\/start\.sh" --open$/m);
  r = await sh([path.join(second, 'uninstall.sh')]); assert.equal(r.code, 0, r.out); assert.ok(!(await up(port))); assert.ok(!fs.existsSync(entry)); assert.ok(fs.existsSync(conf('known-routers.json')), 'settings are kept without a question'); assert.ok(fs.existsSync(path.join(second, 'server-enhanced.js')));
};

const oneLine = async () => {
  const { home, conf, sh, pid } = person('home b');
  const port = await freePort(), script = read(path.join(ROOT, 'install.sh')), dir = path.join(home, '.local/share/xplobox');
  const line = (from, ...args) => sh(['-s', '--', ...args], { input: script, env: { XPLOBOX_FROM: from } });
  let r = await line(pack(copy('v280', '2.8.0')), '--port', String(port));
  assert.equal(r.code, 0, r.out); assert.ok(await up(port)); assert.equal(read(conf('installed')), `version=2.8.0\ndir=${dir}\n`);

  r = await line(pack(copy('v290', '2.9.0'))); assert.equal(r.code, 0, r.out); assert.match(r.out, /updated: 2\.8\.0 → 2\.9\.0/); assert.match(r.out, /did not change/); assert.ok(await up(port));
  assert.deepEqual(fs.readdirSync(path.dirname(dir)).filter(f => f.startsWith('xplobox')), ['xplobox']);

  r = await line(pack(copy('broken', '3.0.0', d => fs.writeFileSync(path.join(d, 'server-enhanced.js'), 'throw new Error("broken on purpose");\n'))));
  assert.equal(r.code, 1); assert.match(r.out, /did not start[\s\S]*Going back to version 2\.9\.0[\s\S]*version 2\.9\.0 is running again/); assert.ok(await up(port)); assert.match(read(path.join(dir, 'package.json')), /"version": "2\.9\.0"/); assert.match(read(conf('installed')), /version=2\.9\.0/);

  // Not downloaded, or not a program: nothing changes. A folder it did not make is never touched.
  const running = pid(); r = await line(`file://${tmp}/no-such-file`); assert.equal(r.code, 1); assert.match(r.out, /could not be downloaded/); assert.equal(pid(), running);
  const mine = path.join(tmp, 'my folder'); fs.mkdirSync(mine); fs.writeFileSync(path.join(mine, 'a'), 'mine');
  r = await sh(['-s'], { input: script, env: { XPLOBOX_FROM: pack(copy('v291', '2.9.1')), XPLOBOX_DIR: mine } }); assert.equal(r.code, 1); assert.match(r.out, /was not made by this installer/); assert.deepEqual(fs.readdirSync(mine), ['a']); assert.equal(pid(), running);
  // Also not one that only has the name of the new or the old version.
  for (const end of ['new', 'old']) {
    const beside = path.join(tmp, `box-${end}`), theirs = `${beside}.${end}`; fs.mkdirSync(theirs); fs.writeFileSync(path.join(theirs, 'a'), 'mine');
    r = await sh(['-s'], { input: script, env: { XPLOBOX_FROM: pack(copy(`v292${end}`, '2.9.2')), XPLOBOX_DIR: beside } }); assert.equal(r.code, 1, r.out); assert.match(r.out, /was not made by this installer/); assert.deepEqual(fs.readdirSync(theirs), ['a']); assert.equal(pid(), running);
  }

  r = await sh([path.join(dir, 'uninstall.sh')]); assert.equal(r.code, 0, r.out); assert.ok(!fs.existsSync(dir)); assert.ok(!(await up(port)));
};

test('install.sh', { skip, concurrency: true }, async (t) => {
  await Promise.all([
    t.test('a new installation, then an update of it from another folder', updates),
    t.test('one line installs, updates, and goes back when the new version does not start', oneLine),
  ]);
});
