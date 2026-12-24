// Logs in by MAC address hundreds of times: a correct password must never be refused.
//   sudo ip netns exec pc node test/chr/maclogin.js      (after boot.sh and probe.js prepare)
// About 1 login in 128 has a zero in front of the shared number, and 1 user in 256 in
// another one that stays the same: a few logins with a few users prove nothing.
// Only made-up passwords are used here.
'use strict';
const { execFileSync } = require('child_process');
const { Client } = require('ssh2');
const { MacConsole } = require('../../lib/mac-telnet.js');
const mac = '52:54:00:00:00:03', sleep = (ms) => new Promise(r => setTimeout(r, ms));
const ip = (...a) => { try { execFileSync('ip', a, { stdio: 'ignore' }); } catch { /* already so */ } };
async function login(username, password) {
  const con = new MacConsole({ mac, username, password });
  try { await con.connect(); return ''; } catch (e) { return e.message; } finally { con.close(); }
}
(async () => {
  ip('addr', 'add', '192.168.88.50/24', 'dev', 'xbtap0');
  const ssh = new Client(); await new Promise((yes, no) => ssh.on('ready', yes).on('error', no).connect({ host: '192.168.88.1', username: 'admin', password: '', readyTimeout: 10000 }));
  const run = (cmd) => new Promise((yes, no) => ssh.exec(cmd, (e, s) => { if (e) return no(e); let o = ''; s.on('data', d => { o += d; }).on('close', () => yes(o)); }));
  // Is the router still there when it does not answer a MAC login? Printed, never an excuse: the login stays wrong.
  const alive = () => Promise.race([run(':put ("up " . [/system resource get uptime] . ", processor " . [/system resource get cpu-load] . "%, free memory " . [/system resource get free-memory])'), sleep(6000).then(() => 'no answer over SSH either')]).catch(e => e.message).then(t => t.trim());
  let bad = 0, asked = 0;
  const tell = (name, answers, good) => { const wrong = answers.filter(a => !good(a)); bad += wrong.length + (answers.length ? 0 : 1); console.log(`${wrong.length || !answers.length ? 'FAIL' : 'ok  '} ${name}: ${answers.length} logins, ${wrong.length} wrong ${[...new Set(wrong)].join(' | ')}`); };
  const fine = (a) => a === '', refused = (a) => /invalid user name or password/.test(a);
  await run('/user add name=stay group=full password="Str0ng-pass-5"'); await sleep(2000);
  const wrong = []; for (let i = 0; i < 4; i++) wrong.push(await login(i % 2 ? 'stay' : 'nobody', 'wrong-pass')); // leaves warnings in the log
  tell('a wrong password is refused', wrong, refused);
  const end = Date.now() + 60000, many = [];
  await Promise.all([1, 2, 3].map(async () => { while (Date.now() < end) many.push(await login('stay', 'Str0ng-pass-5')); }));
  tell('the right password', many, fine);
  // These users are shown the old warnings, and the router has only just learned about them.
  const fresh = []; for (let i = 0; i < 40; i++) { await run(`/user add name=n${i} group=full password="Str0ng-pass-${i}"`); fresh.push(await login(`n${i}`, `Str0ng-pass-${i}`)); }
  tell('a user made a moment ago', fresh, fine);
  await run(':for i from=1 to=1500 do={/user add name=("u" . $i) group=full password="Str0ng-pass-7"}'); await sleep(5000);
  const users = [], stop = Date.now() + 150000; let next = 1;
  await Promise.all([1, 2, 3].map(async () => { while (Date.now() < stop && next <= 1500) { const u = `u${next++}`, a = await login(u, 'Str0ng-pass-7'); users.push(a); if (a) console.log(`     login ${users.length} ${u}: ${a}; again: ${await login(u, 'Str0ng-pass-7') || 'fine'}${asked++ < 5 ? `; the router: ${await alive()}` : ''}`); } }));
  tell('many different users', users, fine);
  ssh.end(); process.exit(bad ? 1 : 0);
})().catch(e => { console.log('FAIL', e.message); process.exit(1); });
